// The CLI's commands, run as a process the way a person runs them.
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Directory } from "@things/core";
import { Effect, Layer } from "effect";
import { assert, describe, it } from "vitest";
import { layerDirectoryDatabase } from "../src/ProjectDatabase.ts";
import { openDirectory } from "../src/StoreDirectory.ts";
import {
  fakeLaunchctl,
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
    assert.match(
      result.stdout,
      /^things dev [0-9a-f]+(-dirty)? \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/,
    );
  });
});

describe("things service", () => {
  it("refuses to install or uninstall from source, writing nothing and running no launchctl", async () => {
    const home = await tempDir();
    const launchctl = await fakeLaunchctl();
    for (const args of [["install"], ["install", "--dir", join(home, "store")], ["uninstall"]]) {
      const result = await run(["service", ...args], {
        env: { HOME: home, PATH: launchctl.path },
      });
      assert.strictEqual(result.code, 1);
      assert.include(result.stderr, "manages no service");
    }
    assert.isFalse(existsSync(join(home, "Library")));
    assert.deepStrictEqual(await launchctl.calls(), []);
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

describe("things backup", () => {
  it("creates, lists and prunes project backups without touching top-level files", async () => {
    const dir = await store(["alpha", "beta"]);
    const backupsRoot = join(dir, "backups");
    await mkdir(backupsRoot);
    const topLevelBackup = join(backupsRoot, "things-20000101T000000Z-periodic.db");
    await writeFile(topLevelBackup, "unrelated");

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
    assert.notInclude(listed.stdout, topLevelBackup);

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
    assert.isTrue(existsSync(topLevelBackup));
  });

  it("takes in directory.db when no project is named, apart from a project named directory", async () => {
    const dir = await store(["alpha", "directory"]);
    await Effect.runPromise(Effect.scoped(openDirectory(dir)));
    const owner = (file: Record<string, unknown>) =>
      file["directory"] === true ? "directory.db" : file["project"];

    const created = await run(["backup", "create", "--dir", dir]);
    assert.strictEqual(created.code, 0, created.stderr);
    const files = lines(created.stdout);
    assert.deepStrictEqual(files.map(owner), ["alpha", "directory", "directory.db"]);
    assert.notProperty(files[2], "project");
    assert.match(
      files[2]?.["path"] as string,
      /\/backups\/@directory\/things-\d{8}T\d{6}Z-manual\.db$/,
    );
    assert.match(files[1]?.["path"] as string, /\/backups\/directory\/things-[^/]+-manual\.db$/);

    const project = await run(["backup", "create", "directory", "--dir", dir]);
    assert.deepStrictEqual(lines(project.stdout).map(owner), ["directory"]);

    const expired = join(dir, "backups", "@directory", "things-20000101T000000Z-manual.db");
    await writeFile(expired, "old");
    const listed = await run(["backup", "list", "--dir", dir]);
    assert.strictEqual(listed.code, 0, listed.stderr);
    assert.deepStrictEqual(lines(listed.stdout).map(owner), [
      "alpha",
      "directory",
      "directory",
      "directory.db",
      "directory.db",
    ]);
    const onlyProject = await run(["backup", "list", "directory", "--dir", dir]);
    assert.deepStrictEqual(lines(onlyProject.stdout).map(owner), ["directory", "directory"]);

    const pruned = await run(["backup", "prune", "--dir", dir]);
    assert.strictEqual(pruned.code, 0, pruned.stderr);
    assert.deepStrictEqual(lines(pruned.stdout), [
      {
        directory: true,
        path: expired,
        reason: "manual",
        created_at: "2000-01-01T00:00:00Z",
        size: 3,
      },
    ]);
  });

  it("backs up a slash-named project into its '+' directory, by name", async () => {
    const dir = await store(["scratch+demo", "things"]);

    const created = await run(["backup", "create", "scratch/demo", "--dir", dir]);
    assert.strictEqual(created.code, 0, created.stderr);
    const [file] = lines(created.stdout);
    assert.strictEqual(file?.["project"], "scratch/demo");
    assert.match(file?.["path"] as string, /\/backups\/scratch\+demo\/things-[^/]+-manual\.db$/);

    const listed = await run(["backup", "list", "--dir", dir]);
    assert.strictEqual(listed.code, 0, listed.stderr);
    assert.deepStrictEqual(
      lines(listed.stdout).map((line) => line["project"]),
      ["scratch/demo"],
    );

    const refused = await run(["backup", "create", "scratch+demo", "--dir", dir]);
    assert.strictEqual(refused.code, 1);
    assert.include(refused.stderr, "isn't usable as a project name");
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

  it("takes an alias for its project, and prints the project's own name", async () => {
    const dir = await store(["alpha", "beta"]);
    assert.strictEqual((await run(["alias", "alpha", "a", "--dir", dir])).code, 0);

    const created = await run(["backup", "create", "a", "--dir", dir]);
    assert.strictEqual(created.code, 0, created.stderr);
    const [file] = lines(created.stdout);
    assert.strictEqual(file?.["project"], "alpha");
    assert.match(file?.["path"] as string, /\/backups\/alpha\/things-[^/]+-manual\.db$/);
    assert.isFalse(existsSync(join(dir, "backups", "a")));

    const expired = join(dir, "backups", "alpha", "things-20000101T000000Z-manual.db");
    await writeFile(expired, "old");
    const listed = await run(["backup", "list", "a", "--dir", dir]);
    assert.strictEqual(listed.code, 0, listed.stderr);
    assert.deepStrictEqual(
      lines(listed.stdout).map((line) => [line["project"], line["path"]]),
      [
        ["alpha", file?.["path"]],
        ["alpha", expired],
      ],
    );

    const pruned = await run(["backup", "prune", "a", "--dir", dir]);
    assert.strictEqual(pruned.code, 0, pruned.stderr);
    assert.deepStrictEqual(
      lines(pruned.stdout).map((line) => [line["project"], line["path"]]),
      [["alpha", expired]],
    );

    // So is a name that differs only in case from the alias.
    const inCase = await run(["backup", "create", "A", "--dir", dir]);
    assert.strictEqual(inCase.code, 0, inCase.stderr);
    assert.strictEqual(lines(inCase.stdout)[0]?.["project"], "alpha");
    assert.isFalse(existsSync(join(dir, "backups", "A")));
  });

  it("backs up, lists and resolves a project whose database's name changed case by the new name", async () => {
    const dir = await store(["alpha"]);
    // The directory registers alpha; then its file becomes ALPHA.db, renamed
    // by hand or copied from another filesystem, so the project takes that
    // name. Through a temporary name, which a case-insensitive filesystem
    // needs.
    assert.strictEqual((await run(["alias", "alpha", "a", "--dir", dir])).code, 0);
    await rename(join(dir, "projects", "alpha.db"), join(dir, "projects", "tmp.db"));
    await rename(join(dir, "projects", "tmp.db"), join(dir, "projects", "ALPHA.db"));

    const created = await run(["backup", "create", "alpha", "--dir", dir]);
    assert.strictEqual(created.code, 0, created.stderr);
    const [file] = lines(created.stdout);
    assert.strictEqual(file?.["project"], "ALPHA");
    assert.match(file?.["path"] as string, /\/backups\/ALPHA\/things-[^/]+-manual\.db$/);

    // Through its alias, and with every project.
    for (const args of [["a"], []]) {
      const listed = await run(["backup", "list", ...args, "--dir", dir]);
      assert.strictEqual(listed.code, 0, listed.stderr);
      assert.deepStrictEqual(
        lines(listed.stdout)
          .filter((line) => "project" in line)
          .map((line) => [line["project"], line["path"]]),
        [["ALPHA", file?.["path"]]],
        args.join(" "),
      );
    }
    assert.deepStrictEqual(await projects(dir), [{ name: "ALPHA", aliases: ["a"] }]);
  });

  it("refuses a project that doesn't exist", async () => {
    const result = await run(["backup", "create", "missing", "--dir", await store()]);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "no project missing");
  });

  it("refuses without --dir under test", async () => {
    const result = await run(["backup", "list"]);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "--dir");
  });
});
