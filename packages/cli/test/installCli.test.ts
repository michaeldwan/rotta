// scripts/install-cli's refusals, which it checks before it builds anything.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, describe, it } from "vitest";

const script = fileURLToPath(new URL("../../../scripts/install-cli", import.meta.url));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tempDir = async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "things-install-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const install = (installDir: string, binDir: string) => {
  const child = spawn(script, [installDir, binDir], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise<{ code: number | null; stderr: string }>((resolve) =>
    child.once("close", (code) => resolve({ code, stderr })),
  );
};

/** A bin dir holding a stand-in for the Go binary at things. */
const binWithGo = async () => {
  const bin = await tempDir();
  await writeFile(join(bin, "things"), "go binary");
  return bin;
};

describe("scripts/install-cli", () => {
  it("refuses an install dir holding files it didn't install, and changes nothing", async () => {
    // ~/.local/share/things, where the Go CLI's setup keeps its plugins.
    const share = await tempDir();
    await mkdir(join(share, "plugins"));
    await writeFile(join(share, "plugins", "marketplace.json"), "{}");
    const bin = await binWithGo();

    const result = await install(share, bin);

    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isn't an earlier install");
    assert.strictEqual(await readFile(join(share, "plugins", "marketplace.json"), "utf8"), "{}");
    assert.deepStrictEqual((await readdir(share)).toSorted(), ["plugins"]);
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), "go binary");
    assert.isFalse(existsSync(join(bin, "things-go")));
  });

  it("refuses an earlier install with files beside it, and changes nothing", async () => {
    // The layout an install into ~/.local/share/things itself would leave.
    const share = await tempDir();
    await writeFile(join(share, "main.js"), "");
    await writeFile(join(share, "package.json"), '{\n  "name": "@michaeldwan/things"\n}\n');
    await mkdir(join(share, "plugins"));
    await writeFile(join(share, "plugins", "marketplace.json"), "{}");
    const bin = await binWithGo();

    const result = await install(share, bin);

    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isn't an earlier install");
    assert.strictEqual(await readFile(join(share, "plugins", "marketplace.json"), "utf8"), "{}");
    assert.deepStrictEqual((await readdir(share)).toSorted(), [
      "main.js",
      "package.json",
      "plugins",
    ]);
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), "go binary");
  });

  it("refuses an install dir that is a file", async () => {
    const parent = await tempDir();
    await writeFile(join(parent, "cli"), "a file");
    const bin = await binWithGo();

    const result = await install(join(parent, "cli"), bin);

    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isn't a directory");
    assert.strictEqual(await readFile(join(parent, "cli"), "utf8"), "a file");
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), "go binary");
  });
});
