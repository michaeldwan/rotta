// The CLI's commands, run as a process the way a person runs them.
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "vitest";
import {
  fakeLaunchctl,
  freePort,
  runCli as run,
  spawnCli,
  tempDir as makeTempDir,
  waitForServer,
} from "./processes.ts";

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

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

describe("things --version", () => {
  it("prints the package version", async () => {
    const result = await run(["--version"]);
    assert.strictEqual(result.code, 0);
    assert.include(result.stdout, version);
  });
});

describe("things service", () => {
  it("refuses to install or uninstall from a source checkout, writing nothing and running no launchctl", async () => {
    const home = await tempDir();
    const launchctl = await fakeLaunchctl();
    for (const args of [["install"], ["install", "--dir", join(home, "store")], ["uninstall"]]) {
      const result = await run(["service", ...args], {
        env: { HOME: home, PATH: launchctl.path, THINGS_EXECUTABLE: join(home, "things") },
      });
      assert.strictEqual(result.code, 1);
      assert.include(result.stderr, "source checkout");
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
