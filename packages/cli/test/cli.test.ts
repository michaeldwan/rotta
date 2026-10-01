// The CLI's commands, run as a process the way a person runs them.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, describe, it } from "vitest";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tempDir = async () => {
  // The real path: a process's cwd has symlinks (macOS's /var) resolved.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "things-cli-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const run = (
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("THINGS_")),
  );
  const child = spawn(process.execPath, [main, ...args], {
    cwd: options.cwd,
    env: { ...env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.once("close", (code) => resolve({ code, stdout, stderr })),
  );
};

const lines = (stdout: string) =>
  stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

/** A store directory with `config.json` and, for each project, an empty database. */
const store = async (
  projects: ReadonlyArray<string> = [],
  config: unknown = { owner: "tester" },
) => {
  const dir = await tempDir();
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
  await mkdir(join(dir, "projects"));
  for (const project of projects) await writeFile(join(dir, "projects", `${project}.db`), "");
  return dir;
};

/** A directory that is a git repo, as far as `init` looks. */
const repo = async () => {
  const dir = await tempDir();
  await mkdir(join(dir, ".git"));
  return dir;
};

describe("things --version", () => {
  it("prints the package version", async () => {
    const result = await run(["--version"]);
    assert.strictEqual(result.code, 0);
    assert.include(result.stdout, version);
  });
});

describe("things init", () => {
  it("creates the project and points both harness configs at it", async () => {
    const dir = await store();
    const root = await repo();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { other: { type: "http", url: "http://example.test/mcp" } } }),
    );

    const result = await run(["init", "demo", "--dir", dir], {
      cwd: join(root, "src"),
      env: { THINGS_WEB_PORT: "7719" },
    });
    assert.strictEqual(result.code, 0, result.stderr);
    const url = "http://127.0.0.1:7719/tester/demo/mcp";
    const [output] = lines(result.stdout);
    assert.deepInclude(output, { project: "demo", url, created: true });
    assert.deepStrictEqual(output?.["files"], [
      { path: join(root, ".mcp.json"), status: "updated" },
      { path: join(root, ".pi", "mcp.json"), status: "created" },
    ]);
    assert.isTrue(existsSync(join(dir, "projects", "demo.db")));

    const claude = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
    assert.deepStrictEqual(claude.mcpServers, {
      other: { type: "http", url: "http://example.test/mcp" },
      things: { type: "http", url },
    });
    const pi = JSON.parse(await readFile(join(root, ".pi", "mcp.json"), "utf8"));
    assert.deepStrictEqual(pi, { mcpServers: { things: { type: "http", url } } });

    const again = await run(["init", "demo", "--dir", dir], {
      cwd: root,
      env: { THINGS_WEB_PORT: "7719" },
    });
    assert.strictEqual(again.code, 0, again.stderr);
    const [second] = lines(again.stdout);
    assert.deepInclude(second, { created: false });
    const files = (second?.["files"] ?? []) as Array<{ status: string }>;
    assert.deepStrictEqual(
      files.map((file) => file.status),
      ["unchanged", "unchanged"],
    );
  });

  it("uses port 7720 when THINGS_WEB_PORT is unset", async () => {
    const root = await repo();
    const result = await run(["init", "demo", "--dir", await store()], { cwd: root });
    assert.strictEqual(result.code, 0, result.stderr);
    assert.deepInclude(lines(result.stdout)[0], { url: "http://127.0.0.1:7720/tester/demo/mcp" });
  });

  const refusals: ReadonlyArray<{
    readonly name: string;
    readonly args?: ReadonlyArray<string>;
    readonly config?: string;
    readonly mcpJson?: string;
    readonly outsideRepo?: boolean;
    readonly error: string;
  }> = [
    {
      name: "a project name that isn't a path segment",
      args: ["init", ".."],
      error: "project name",
    },
    { name: "a reserved project name", args: ["init", "_"], error: "project name" },
    { name: "a malformed config.json", config: "{bad", error: "config.json" },
    { name: "an owner that isn't a path segment", config: '{"owner":"a/b"}', error: "owner" },
    { name: "a .mcp.json that isn't an MCP config", mcpJson: "[1]", error: ".mcp.json" },
    { name: "running outside a git repo", outsideRepo: true, error: "git repository" },
  ];
  for (const refusal of refusals) {
    it(`refuses ${refusal.name}, writing nothing`, async () => {
      const dir = await store();
      if (refusal.config !== undefined) await writeFile(join(dir, "config.json"), refusal.config);
      const root = refusal.outsideRepo ? await tempDir() : await repo();
      if (refusal.mcpJson !== undefined) await writeFile(join(root, ".mcp.json"), refusal.mcpJson);

      const result = await run([...(refusal.args ?? ["init", "demo"]), "--dir", dir], {
        cwd: root,
      });
      assert.strictEqual(result.code, 1);
      assert.include(result.stderr, refusal.error);
      assert.isFalse(existsSync(join(dir, "projects", "demo.db")));
      assert.isFalse(existsSync(join(root, ".pi")));
      if (refusal.mcpJson === undefined) assert.isFalse(existsSync(join(root, ".mcp.json")));
    });
  }

  it("refuses a project name that differs only in case from an existing project", async () => {
    const dir = await store(["Demo"]);
    const root = await repo();

    const result = await run(["init", "demo", "--dir", dir], { cwd: root });
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "differs only in case");
    assert.deepStrictEqual(await readdir(join(dir, "projects")), ["Demo.db"]);
    assert.isFalse(existsSync(join(root, ".mcp.json")));
    assert.isFalse(existsSync(join(root, ".pi")));
  });

  it("refuses without --dir when run from a checkout", async () => {
    const result = await run(["init", "demo"], { cwd: await repo() });
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "--dir");
  });
});

describe("things backup", () => {
  it("creates, lists and prunes backups per project, beside the Go CLI's", async () => {
    const dir = await store(["alpha", "beta"]);
    const goBackups = join(dir, "backups");
    await mkdir(goBackups);
    const goBackup = join(goBackups, "things-20000101T000000Z-periodic.db");
    await writeFile(goBackup, "go");

    const created = await run(["backup", "create", "--dir", dir]);
    assert.strictEqual(created.code, 0, created.stderr);
    const files = lines(created.stdout);
    assert.deepStrictEqual(
      files.map((file) => [file["project"], file["reason"]]),
      [
        ["alpha", "manual"],
        ["beta", "manual"],
      ],
    );
    for (const file of files) {
      assert.match(
        file["path"] as string,
        new RegExp(`/backups/${file["project"]}/things-\\d{8}T\\d{6}Z-manual\\.db$`),
      );
      assert.match(file["created_at"] as string, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      assert.isAbove(file["size"] as number, 0);
    }

    const one = await run(["backup", "create", "beta", "--dir", dir]);
    assert.deepStrictEqual(
      lines(one.stdout).map((file) => file["project"]),
      ["beta"],
    );

    // An expired backup, and a file that isn't a backup, in alpha's directory.
    const expired = join(dir, "backups", "alpha", "things-20000101T000000Z-manual.db");
    await writeFile(expired, "old");
    await writeFile(join(dir, "backups", "alpha", "notes.txt"), "notes");

    const listed = await run(["backup", "list", "--dir", dir]);
    assert.strictEqual(listed.code, 0, listed.stderr);
    const all = lines(listed.stdout);
    assert.deepStrictEqual(
      all.map((file) => file["project"]),
      ["alpha", "alpha", "beta", "beta"],
    );
    assert.strictEqual(all[1]?.["path"], expired);
    assert.deepInclude(all[1], { reason: "manual", created_at: "2000-01-01T00:00:00Z", size: 3 });
    assert.notInclude(listed.stdout, "notes.txt");
    assert.notInclude(listed.stdout, goBackup);

    const onlyBeta = await run(["backup", "list", "beta", "--dir", dir]);
    assert.deepStrictEqual(
      lines(onlyBeta.stdout).map((file) => file["project"]),
      ["beta", "beta"],
    );

    const pruned = await run(["backup", "prune", "--dir", dir]);
    assert.strictEqual(pruned.code, 0, pruned.stderr);
    assert.deepStrictEqual(lines(pruned.stdout), [
      {
        project: "alpha",
        path: expired,
        reason: "manual",
        created_at: "2000-01-01T00:00:00Z",
        size: 3,
      },
    ]);
    assert.isFalse(existsSync(expired));
    assert.isTrue(existsSync(goBackup));
  });

  it("lists and prunes without opening the database, so a corrupt one doesn't stop them", async () => {
    const dir = await store();
    await writeFile(join(dir, "projects", "broken.db"), "not sqlite");
    await mkdir(join(dir, "backups", "broken"), { recursive: true });
    const old = join(dir, "backups", "broken", "things-20000101T000000Z-manual.db");
    await writeFile(old, "old");

    const listed = await run(["backup", "list", "broken", "--dir", dir]);
    assert.strictEqual(listed.code, 0, listed.stderr);
    assert.include(listed.stdout, old);
    const pruned = await run(["backup", "prune", "broken", "--dir", dir]);
    assert.strictEqual(pruned.code, 0, pruned.stderr);
    assert.include(pruned.stdout, old);

    const created = await run(["backup", "create", "broken", "--dir", dir]);
    assert.strictEqual(created.code, 1);
    assert.include(created.stderr, "not a database");
  });

  it("refuses a project that doesn't exist", async () => {
    const result = await run(["backup", "create", "missing", "--dir", await store()]);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "no project missing");
  });

  it("refuses without --dir when run from a checkout", async () => {
    const result = await run(["backup", "list"]);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "--dir");
  });
});
