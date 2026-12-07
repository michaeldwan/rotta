// The CLI compiled into a single-file Bun binary for this machine by
// scripts/build-cli.ts, run as a process: it reports the CLI package's version
// and needs --dir for a push or pull, as the published package does; it
// installs the skills it was built with; setup copies it to the fixed path
// and records it there; it pushes and pulls on the SQLite Bun uses on this
// platform; and it ignores the .env and bunfig.toml of the directory it runs
// in. The build writes its checksum beside it.
//
// With ROTTA_BINARY set to a binary scripts/build-cli.ts built, the tests run
// that one instead of building, as CI does on each platform's own runner.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, assert, beforeAll, describe, it } from "vitest";
import cli from "../package.json" with { type: "json" };
import { readSkills, skillsPath } from "../src/skills.ts";
import { startHostedFake } from "./hostedFake.ts";
import { scratchHome } from "./home.ts";
import { runProgram, type SpawnOptions } from "./processes.ts";
import { runEffect } from "./services.ts";
import { emptyStore, fileRows, projectRows, storePaths, storeWith } from "./stores.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));

const given = process.env["ROTTA_BINARY"];
let out: string;
let binary: string;

beforeAll(() => {
  if (given) {
    binary = realpathSync(given);
    out = dirname(binary);
    return;
  }
  out = realpathSync(mkdtempSync(join(tmpdir(), "rotta-binary-")));
  // `bun` is on PATH where mise runs the tests, which pins it.
  binary = execFileSync("bun", [join(root, "scripts", "build-cli.ts"), "--host", out], {
    encoding: "utf8",
  }).trim();
}, 120_000);

afterAll(() => {
  if (!given) rmSync(out, { recursive: true, force: true });
});

const run = (args: ReadonlyArray<string>, options?: SpawnOptions) =>
  runProgram(binary, args, options);

describe("the compiled CLI", () => {
  it("has its checksum in the SHA256SUMS beside it", () => {
    const sum = createHash("sha256").update(readFileSync(binary)).digest("hex");
    assert.include(
      readFileSync(join(out, "SHA256SUMS"), "utf8").split("\n"),
      `${sum}  ${basename(binary)}`,
    );
  });

  it("prints the CLI package's version", async () => {
    const result = await run(["--version"]);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.strictEqual(result.stdout, `rotta ${cli.version}\n`);
  });

  it("refuses a push or pull without --dir", async () => {
    for (const command of ["push", "pull"]) {
      const result = await run([command, "alpha", "http://127.0.0.1:9"]);
      assert.strictEqual(result.code, 1, command);
      assert.match(result.stderr, /^rotta: no store directory: pass --dir/, command);
    }
  });

  it("installs the skills it was built with", async () => {
    const s = await scratchHome();
    const skills = join(s.home, "skills");
    const result = await run(
      ["setup", "--url", "http://127.0.0.1:8787", "--skills-dir", skills, "generic"],
      { cwd: s.home, env: s.env },
    );
    assert.strictEqual(result.code, 0, result.stderr);
    assert.deepStrictEqual(
      await runEffect(readSkills(skills)),
      await runEffect(readSkills(join(root, ...skillsPath))),
    );
  });

  it("copies itself to the fixed path, replacing an older copy, and records that copy, which runs", async () => {
    const s = await scratchHome();
    const fixed = join(s.env["XDG_DATA_HOME"]!, "rotta", "bin", "rotta");
    await mkdir(dirname(fixed), { recursive: true });
    await writeFile(fixed, "an older copy");
    const first = await run(["--json", "setup", "--url", "http://127.0.0.1:8787", "generic"], {
      cwd: s.home,
      env: s.env,
    });
    assert.strictEqual(first.code, 0, first.stderr);
    const report = JSON.parse(first.stdout);
    assert.deepStrictEqual(report.relay, { command: fixed, changed: true, copied_from: binary });
    const entry = report.harnesses[0].steps.register.entry.mcpServers.rotta;
    assert.deepStrictEqual([entry.command, ...entry.args], [fixed, "mcp", "--harness", "generic"]);
    assert.deepStrictEqual(JSON.parse(await readFile(s.configFile, "utf8")).relay, {
      command: fixed,
    });
    const version = await runProgram(fixed, ["--version"]);
    assert.strictEqual(version.stdout, `rotta ${cli.version}\n`, version.stderr);
    // Run from the copy, setup has nothing to copy or record.
    const again = await runProgram(fixed, ["--json", "setup", "generic"], {
      cwd: s.home,
      env: s.env,
    });
    assert.strictEqual(again.code, 0, again.stderr);
    assert.deepStrictEqual(JSON.parse(again.stdout).relay, { command: fixed, changed: false });
  });

  it("uninstall removes the copy setup made, and leaves the binary it ran from", async () => {
    const s = await scratchHome();
    // A PATH with no harness program on it, so uninstall finds and runs none.
    const env = { ...s.env, PATH: await s.directory("bin") };
    const fixed = join(s.env["XDG_DATA_HOME"]!, "rotta", "bin", "rotta");
    const setUp = async () => {
      const result = await run(["--json", "setup", "--url", "http://127.0.0.1:8787", "generic"], {
        cwd: s.home,
        env,
      });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.isTrue(existsSync(fixed));
    };
    await setUp();
    const elsewhere = await run(["--json", "uninstall"], { cwd: s.home, env });
    assert.strictEqual(elsewhere.code, 0, elsewhere.stderr);
    const report = JSON.parse(elsewhere.stdout);
    assert.deepInclude(report.removed, { what: "binary", path: fixed });
    assert.deepInclude(report.removed, { what: "config", path: s.configFile });
    assert.strictEqual(report.cli_left.path, binary);
    assert.isFalse(existsSync(fixed));
    assert.isFalse(existsSync(s.configFile));
    assert.isTrue(existsSync(binary));
    // Run from the copy, it removes the file it runs from and leaves nothing to report.
    await setUp();
    const own = await runProgram(fixed, ["--json", "uninstall"], { cwd: s.home, env });
    assert.strictEqual(own.code, 0, own.stderr);
    assert.strictEqual(JSON.parse(own.stdout).cli_left, undefined);
    assert.isFalse(existsSync(fixed));
  });

  it("pushes a project and pulls it back", async () => {
    const dir = await storeWith("alpha");
    const fake = await startHostedFake();
    const pushed = await run(["--json", "push", "alpha", fake.origin, "--dir", dir]);
    assert.strictEqual(pushed.code, 0, pushed.stderr);
    const local = await projectRows(dir, "alpha");
    assert.deepStrictEqual(await projectRows(fake.store, "alpha"), local);

    const other = await emptyStore();
    const pulled = await run(["--json", "pull", "alpha", fake.origin, "--dir", other]);
    assert.strictEqual(pulled.code, 0, pulled.stderr);
    assert.strictEqual(JSON.parse(pulled.stdout).database, storePaths(other).database("alpha"));
    assert.deepStrictEqual(await projectRows(other, "alpha"), local);

    // Replacing the rows backs them up first, with VACUUM INTO.
    const replaced = await run([
      "--json",
      "pull",
      "alpha",
      fake.origin,
      "--replace",
      "--dir",
      other,
    ]);
    assert.strictEqual(replaced.code, 0, replaced.stderr);
    assert.deepStrictEqual(await fileRows(JSON.parse(replaced.stdout).saved), local);
    assert.deepStrictEqual(await projectRows(other, "alpha"), local);
  });

  it("ignores the .env and bunfig.toml of the directory it runs in", async () => {
    const s = await scratchHome();
    const dir = await s.directory("project");
    await writeFile(join(dir, ".env"), "ROTTA_PROJECT=from-dotenv\n");
    await writeFile(join(dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    await writeFile(join(dir, "preload.ts"), 'console.log("preloaded");\n');
    const result = await run(["identify"], { cwd: dir, env: s.env });
    assert.strictEqual(result.code, 0, result.stderr);
    const identity = JSON.parse(result.stdout);
    assert.isUndefined(identity.project.value);
    assert.match(identity.project.missing, /ROTTA_PROJECT is unset/);
  });
});
