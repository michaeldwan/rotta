// The CLI as the published package builds it (tsdown.config.ts), run as a
// process: it reports the package's version and has no default store.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, assert, beforeAll, describe, it } from "vitest";
import cli from "../package.json" with { type: "json" };
import { spawnNode, tempDir } from "./processes.ts";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
// Under the package's node_modules, so the build's imports of its
// dependencies resolve, as they do once the package is installed.
const outDir = join(packageDir, "node_modules", ".rotta-test", `packed-${process.pid}`);
const main = join(outDir, "main.js");

beforeAll(() => {
  mkdirSync(outDir, { recursive: true });
  execFileSync("pnpm", ["exec", "tsdown", "--out-dir", outDir, "--logLevel", "error"], {
    cwd: packageDir,
    stdio: ["ignore", "ignore", "inherit"],
  });
}, 60_000);

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const run = async (args: ReadonlyArray<string>, cwd?: string) => {
  const child = spawnNode([main, ...args], cwd === undefined ? {} : { cwd });
  const code = await child.exited;
  return { code, stdout: child.stdout(), stderr: child.stderr() };
};

describe("the packed things", () => {
  it("prints the package's version", async () => {
    const result = await run(["--version"]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.stdout, `things ${cli.version}\n`);
  });

  for (const command of ["push", "pull"]) {
    it(`refuses ${command} without --dir, naming --dir`, async () => {
      const cwd = await tempDir("rotta-packed-");
      const result = await run([command, "things", "http://127.0.0.1:1"], cwd);
      assert.strictEqual(result.code, 1);
      assert.include(result.stderr, "--dir");
      assert.notInclude(result.stderr, "under test");
    });
  }
});
