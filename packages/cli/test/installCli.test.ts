// scripts/install-cli's refusals, which it checks before it compiles anything,
// its replacement of an earlier install, and its recovery from a failed
// compile. A stub compile.ts stands in for bun's, which `mise run
// test:compiled` and a scratch install exercise.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { tempDir as makeTempDir, track } from "./processes.ts";

const script = fileURLToPath(new URL("../../../scripts/install-cli", import.meta.url));

const tempDir = () => makeTempDir("things-install-");

/** A stub bearing the marker compile.ts embeds in a standalone executable. */
const stubThings = '#!/bin/sh\n# // things standalone executable\necho "things stub"\n';
const olderThings = "#!/bin/sh\n# dev.things.serve\n";

const launcher =
  "#!/bin/sh\n# things launcher, written by scripts/install-cli\nexec node main.js\n";

/**
 * A checkout holding a copy of install-cli and a stub compile.ts that writes
 * `<out>/stub-target/things`, and fails after creating it when FAIL_COMPILE
 * is set.
 */
const stubCheckout = async () => {
  const root = await tempDir();
  const compiler = join(root, "packages", "cli", "scripts");
  await mkdir(join(root, "scripts"));
  await mkdir(compiler, { recursive: true });
  const executable = join(root, "scripts", "install-cli");
  await writeFile(executable, await readFile(script), { mode: 0o755 });
  await writeFile(
    join(compiler, "compile.ts"),
    `import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
assert.deepEqual(process.argv.slice(2, 4), ["--production", "--out"]);
const dir = join(process.argv[4], "stub-target");
mkdirSync(dir);
writeFileSync(join(dir, "things"), ${JSON.stringify(stubThings)}, { mode: 0o755 });
if (process.env.FAIL_COMPILE) process.exit(1);
`,
  );
  return { root, executable, bin: join(root, "bin") };
};

const install = (executable: string, bin: string, env: Record<string, string> = {}) => {
  const child = track(
    spawn(executable, [bin], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.once("close", (code) => resolve({ code, stdout, stderr })),
  );
};

describe("scripts/install-cli", () => {
  it("installs the compiled executable, and reinstalls over it", async () => {
    const { executable, bin } = await stubCheckout();
    for (let i = 0; i < 2; i++) {
      const result = await install(executable, bin);
      assert.strictEqual(result.code, 0, result.stderr);
      assert.strictEqual(result.stdout, `installed things stub at ${join(bin, "things")}\n`);
      assert.deepStrictEqual(await readdir(bin), ["things"]);
    }
    assert.strictEqual(
      spawnSync(join(bin, "things"), { encoding: "utf8" }).stdout,
      "things stub\n",
    );
  });

  it.each([
    ["an older compiled executable", olderThings],
    ["the old shell launcher", launcher],
  ])("replaces %s", async (_, previous) => {
    const { executable, bin } = await stubCheckout();
    await mkdir(bin);
    await writeFile(join(bin, "things"), previous, { mode: 0o755 });
    const result = await install(executable, bin);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), stubThings);
  });

  it("keeps the earlier install and removes its staging after a failed compile, so a retry installs", async () => {
    const { executable, bin } = await stubCheckout();
    await mkdir(bin);
    await writeFile(join(bin, "things"), launcher, { mode: 0o755 });

    const failed = await install(executable, bin, { FAIL_COMPILE: "1" });
    assert.strictEqual(failed.code, 1);
    assert.deepStrictEqual(await readdir(bin), ["things"]);
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), launcher);

    const retry = await install(executable, bin);
    assert.strictEqual(retry.code, 0, retry.stderr);
    assert.deepStrictEqual(await readdir(bin), ["things"]);
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), stubThings);
  });

  it("refuses an unrelated file, leaving it and the files beside it alone", async () => {
    const { executable, bin } = await stubCheckout();
    await mkdir(bin);
    await writeFile(join(bin, "things"), "unrelated executable");
    await writeFile(join(bin, "keep.txt"), "leave this alone");

    const result = await install(executable, bin);

    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isn't an earlier install");
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), "unrelated executable");
    assert.strictEqual(await readFile(join(bin, "keep.txt"), "utf8"), "leave this alone");
    assert.deepStrictEqual((await readdir(bin)).toSorted(), ["keep.txt", "things"]);
  });

  it("refuses a symlink, including a dangling one, without changing its target", async () => {
    const { root, executable } = await stubCheckout();
    const target = join(root, "original");
    await writeFile(target, launcher);
    for (const linkTarget of [target, join(root, "missing")]) {
      const bin = await tempDir();
      await symlink(linkTarget, join(bin, "things"));
      const result = await install(executable, bin);
      assert.strictEqual(result.code, 1);
      assert.include(result.stderr, "isn't an earlier install");
      assert.strictEqual(await readlink(join(bin, "things")), linkTarget);
      assert.strictEqual(await readFile(target, "utf8"), launcher);
    }
  });

  it("refuses an occupied staging path instead of deleting it", async () => {
    const { executable, bin } = await stubCheckout();
    await mkdir(bin);
    await writeFile(join(bin, "things.new"), "unrelated");
    const result = await install(executable, bin);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "already exists");
    assert.strictEqual(await readFile(join(bin, "things.new"), "utf8"), "unrelated");
    assert.isFalse(existsSync(join(bin, "things")));
  });
});
