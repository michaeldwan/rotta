// The CLI's commands, run as a process the way a person runs them.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Directory } from "@things/core";
import { Effect, Layer } from "effect";
import { assert, describe, it } from "vitest";
import { layerDirectoryDatabase } from "../src/ProjectDatabase.ts";
import { openDirectory } from "../src/StoreDirectory.ts";
import {
  freePort,
  runCli as run,
  spawnCli,
  tempDir as makeTempDir,
  waitForServer,
} from "./processes.ts";

const tempDir = () => makeTempDir("things-cli-");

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

/** The store's projects as its directory lists them. */
const projects = (dir: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(openDirectory(dir), (directory) => directory(Directory.listProjects)),
    ),
  );

describe("things --version", () => {
  it("prints a dev version from source", async () => {
    const result = await run(["--version"]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.stdout, "things v0.0.0-dev\n");
  });
});

describe("things dash", () => {
  /** A server on a store holding `projects`, and its port. */
  const serving = async (projects: ReadonlyArray<string>) => {
    const dir = await store(projects);
    const port = await freePort();
    const server = spawnCli(["serve", "--dir", dir], { env: { THINGS_WEB_PORT: String(port) } });
    await waitForServer(server, dir);
    return { dir, origin: `http://127.0.0.1:${port}` };
  };

  it("prints the dashboard URL of the named project, THINGS_PROJECT's, or the project list", async () => {
    const { dir, origin } = await serving(["alpha", "scratch+demo"]);

    const named = await run(["dash", "alpha", "--dir", dir, "--print"]);
    assert.strictEqual(named.code, 0, named.stderr);
    assert.strictEqual(named.stdout, `${origin}/alpha/\n`);

    const fromEnv = await run(["dash", "--dir", dir, "--print"], {
      env: { THINGS_PROJECT: "scratch/demo" },
    });
    assert.strictEqual(fromEnv.code, 0, fromEnv.stderr);
    assert.strictEqual(fromEnv.stdout, `${origin}/scratch/demo/\n`);

    const empty = await run(["dash", "", "--dir", dir, "--print"], {
      env: { THINGS_PROJECT: "alpha" },
    });
    assert.strictEqual(empty.code, 0, empty.stderr);
    assert.strictEqual(empty.stdout, `${origin}/alpha/\n`);

    const list = await run(["dash", "--dir", dir, "--print"]);
    assert.strictEqual(list.code, 0, list.stderr);
    assert.strictEqual(list.stdout, `${origin}/\n`);
  });

  it("refuses a project with no database", async () => {
    const { dir } = await serving(["alpha"]);
    const result = await run(["dash", "beta", "--dir", dir, "--print"]);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "beta");
  });

  it("refuses a store no server is running on", async () => {
    const dir = await store(["alpha"]);
    const result = await run(["dash", "alpha", "--dir", dir, "--print"]);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "things serve");
  });
});

describe("things alias and unalias", () => {
  it("adds an alias to a project, named by the project or another alias in any case, and removes it", async () => {
    const dir = await store(["alpha", "scratch+demo"]);

    const added = await run(["alias", "alpha", "a", "--dir", dir]);
    assert.strictEqual(added.code, 0, added.stderr);
    assert.deepStrictEqual(lines(added.stdout), [{ project: "alpha", alias: "a" }]);

    const throughAlias = await run(["alias", "A", "al/pha", "--dir", dir]);
    assert.strictEqual(throughAlias.code, 0, throughAlias.stderr);
    assert.deepStrictEqual(lines(throughAlias.stdout), [{ project: "alpha", alias: "al/pha" }]);

    const slashed = await run(["alias", "scratch/demo", "demo", "--dir", dir]);
    assert.deepStrictEqual(lines(slashed.stdout), [{ project: "scratch/demo", alias: "demo" }]);
    assert.deepStrictEqual(await projects(dir), [
      { name: "alpha", aliases: ["a", "al/pha"] },
      { name: "scratch/demo", aliases: ["demo"] },
    ]);

    // In another case, it prints the alias as it was added.
    const removed = await run(["unalias", "A", "--dir", dir]);
    assert.strictEqual(removed.code, 0, removed.stderr);
    assert.deepStrictEqual(lines(removed.stdout), [{ project: "alpha", alias: "a" }]);
    assert.deepStrictEqual(await projects(dir), [
      { name: "alpha", aliases: ["al/pha"] },
      { name: "scratch/demo", aliases: ["demo"] },
    ]);

    // The name is free again, for another project.
    const reused = await run(["alias", "demo", "a", "--dir", dir]);
    assert.deepStrictEqual(lines(reused.stdout), [{ project: "scratch/demo", alias: "a" }]);
  });

  it("refuses a taken or unusable alias, an unknown project, and a name that isn't an alias", async () => {
    const dir = await store(["alpha", "beta"]);
    assert.strictEqual((await run(["alias", "alpha", "a", "--dir", dir])).code, 0);

    const refusals: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [["alias", "alpha", "beta"], 'is taken by project "beta"'],
      [["alias", "beta", "Alpha"], 'differs only in case from project "alpha"'],
      [["alias", "beta", "A"], 'an alias of project "alpha"'],
      [["alias", "beta", "a+b"], `alias "a+b" isn't usable as an alias`],
      [["alias", "gamma", "g"], 'no project or alias "gamma"'],
      [["unalias", "alpha"], 'no alias "alpha"'],
      [["unalias", "Alpha"], 'no alias "Alpha"'],
    ];
    for (const [args, error] of refusals) {
      const result = await run([...args, "--dir", dir]);
      assert.strictEqual(result.code, 1, args.join(" "));
      assert.strictEqual(result.stdout, "");
      assert.match(result.stderr, /^things: [^\n]+\n$/);
      assert.include(result.stderr, error);
    }
    assert.deepStrictEqual(await projects(dir), [
      { name: "alpha", aliases: ["a"] },
      { name: "beta", aliases: [] },
    ]);
  });

  it("refuses a directory.db a newer build migrated in one line", async () => {
    const dir = await store(["alpha"]);
    await Effect.runPromise(
      Layer.build(
        layerDirectoryDatabase(join(dir, "directory.db"), join(dir, "backups", "@directory"), {
          migrations: { ...Directory.migrations, "0002_newer": Effect.void },
        }),
      ).pipe(Effect.scoped),
    );
    const result = await run(["alias", "alpha", "a", "--dir", dir]);
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /^things: [^\n]+\n$/);
    assert.include(result.stderr, "newer than this build");
  });

  it("works while a server runs on the store, and dash opens an alias's project", async () => {
    const dir = await store(["alpha"]);
    const port = await freePort();
    const server = spawnCli(["serve", "--dir", dir], { env: { THINGS_WEB_PORT: String(port) } });
    await waitForServer(server, dir);

    const added = await run(["alias", "alpha", "a", "--dir", dir]);
    assert.strictEqual(added.code, 0, added.stderr);

    const named = await run(["dash", "a", "--dir", dir, "--print"]);
    assert.strictEqual(named.code, 0, named.stderr);
    assert.strictEqual(named.stdout, `http://127.0.0.1:${port}/alpha/\n`);
    const fromEnv = await run(["dash", "--dir", dir, "--print"], {
      env: { THINGS_PROJECT: "a" },
    });
    assert.strictEqual(fromEnv.stdout, `http://127.0.0.1:${port}/alpha/\n`);

    const removed = await run(["unalias", "a", "--dir", dir]);
    assert.strictEqual(removed.code, 0, removed.stderr);
    const gone = await run(["dash", "a", "--dir", dir, "--print"]);
    assert.strictEqual(gone.code, 1);
    assert.include(gone.stderr, "no project a");
    assert.isNull(server.child.exitCode);
  });
});
