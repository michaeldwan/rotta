// Exercise the same script data:seed/data:reset run, on scratch sources and stores.
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { freePort, spawnCli, spawnNode, tempDir, waitForServer } from "./processes.ts";

const script = fileURLToPath(new URL("../scripts/seed-dev.ts", import.meta.url));
const older = "things-20260101T000000Z-manual.db";
const newer = "things-20260102T000000Z-periodic.db";

const seed = async (store: string, source: string, reset = false, env?: Record<string, string>) => {
  const run = spawnNode([script, ...(reset ? ["--reset"] : []), store, source], env ? { env } : {});
  return { code: await run.exited, stderr: run.stderr() };
};
const fixture = async () => {
  const root = await tempDir("things-seed-");
  const source = join(root, "source");
  await mkdir(source);
  return { root, source, store: join(root, "dev") };
};
const snapshot = async (source: string, project: string, name = newer, content = "snapshot") => {
  const dir = join(source, "backups", project);
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
};

// Use a database with its own schema to check that seeding copies the bytes
// unchanged, without preparing it for this branch's schema.
const snapshotWithSchema = async (source: string, project: string) => {
  const path = await snapshot(source, project, newer, "");
  const database = new DatabaseSync(path);
  database.exec(
    "PRAGMA user_version = 99999; CREATE TABLE sentinel (value TEXT); INSERT INTO sentinel VALUES ('keep');",
  );
  database.close();
  return path;
};

describe("dev backup seeding", () => {
  it("copies the newest snapshot per project byte-for-byte, without opening live databases or migrating snapshots", async () => {
    const { source, store } = await fixture();
    await snapshot(source, "alpha", older, "old");
    const alpha = await snapshotWithSchema(source, "alpha");
    const slash = await snapshot(source, "scratch+demo");
    // Top-level legacy backups and invalid names aren't TS project snapshots.
    await writeFile(join(source, "backups", newer), "legacy");
    await snapshot(source, "alpha", "things-20269999T999999Z-manual.db", "invalid");
    await snapshot(source, "_", newer, "invalid project");
    await mkdir(join(source, "projects"));
    await writeFile(join(source, "projects", "alpha.db"), "never open this live database");
    await writeFile(join(source, "config.json"), "never read this config");
    const bytes = await readFile(alpha);

    const result = await seed(store, source);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.deepStrictEqual((await readdir(join(store, "projects"))).toSorted(), [
      "alpha.db",
      "scratch+demo.db",
    ]);
    assert.deepStrictEqual(await readFile(join(store, "projects", "alpha.db")), bytes);
    assert.deepStrictEqual(await readFile(alpha), bytes);
    assert.deepStrictEqual(
      await readFile(join(store, "projects", "scratch+demo.db")),
      await readFile(slash),
    );
    assert.strictEqual((await stat(join(store, "projects", "alpha.db"))).mode & 0o777, 0o600);
    assert.deepStrictEqual((await readdir(store)).toSorted(), ["projects", "seeded-from"]);
    assert.strictEqual(
      await readFile(join(source, "projects", "alpha.db"), "utf8"),
      "never open this live database",
    );
    assert.deepStrictEqual(
      (await readdir(join(source, "backups", "alpha"))).toSorted(),
      [older, newer, "things-20269999T999999Z-manual.db"].toSorted(),
    );
  });

  it("copies the directory's newest snapshot to directory.db, never taking it for a project's", async () => {
    const { source, store } = await fixture();
    await snapshot(source, "alpha");
    await snapshot(source, "@directory", older, "old directory");
    await snapshot(source, "@directory", newer, "directory");

    const result = await seed(store, source);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.deepStrictEqual(await readdir(join(store, "projects")), ["alpha.db"]);
    assert.strictEqual(await readFile(join(store, "directory.db"), "utf8"), "directory");
    assert.strictEqual((await stat(join(store, "directory.db"))).mode & 0o777, 0o600);
    const marker = JSON.parse(await readFile(join(store, "seeded-from"), "utf8")) as {
      snapshots: Array<Record<string, unknown>>;
    };
    assert.deepStrictEqual(
      marker.snapshots.map((file) => file["project"] ?? file["directory"]),
      ["alpha", true],
    );
  });

  it("seeds no directory.db when the source has no directory snapshot", async () => {
    const { source, store } = await fixture();
    await snapshot(source, "alpha");
    await snapshot(source, "@directory", "notes.txt", "not a backup");
    assert.strictEqual((await seed(store, source)).code, 0);
    assert.isFalse(existsSync(join(store, "directory.db")));
  });

  it("leaves completed seeds and local edits alone; reset replaces the whole store rather than mixing projects", async () => {
    const { source, store } = await fixture();
    await snapshot(source, "old-project");
    assert.strictEqual((await seed(store, source)).code, 0);
    await writeFile(join(store, "projects", "old-project.db"), "local edits");
    await rm(join(source, "backups", "old-project"), { recursive: true });
    await snapshot(source, "new-project", newer, "new data");
    const marker = await readFile(join(store, "seeded-from"));

    assert.strictEqual((await seed(store, source)).code, 0);
    assert.strictEqual(
      await readFile(join(store, "projects", "old-project.db"), "utf8"),
      "local edits",
    );
    assert.deepStrictEqual(await readFile(join(store, "seeded-from")), marker);
    assert.isFalse(existsSync(join(store, "projects", "new-project.db")));

    const reset = await seed(store, source, true);
    assert.strictEqual(reset.code, 0, reset.stderr);
    assert.deepStrictEqual(await readdir(join(store, "projects")), ["new-project.db"]);
    assert.strictEqual(
      await readFile(join(store, "projects", "new-project.db"), "utf8"),
      "new data",
    );
  });

  it("refuses unmarked or damaged nonempty destinations, even on reset", async () => {
    const { source, store } = await fixture();
    await snapshot(source, "alpha");
    await mkdir(store);
    await writeFile(join(store, "keep"), "don't delete");
    for (const marker of [undefined, "invalid", "null"]) {
      if (marker !== undefined) await writeFile(join(store, "seeded-from"), marker);
      for (const reset of [false, true]) {
        const result = await seed(store, source, reset);
        assert.strictEqual(result.code, 1);
        assert.include(result.stderr, "isn't a seeded dev store");
        assert.strictEqual(await readFile(join(store, "keep"), "utf8"), "don't delete");
      }
    }
  });

  it("preserves a previous seed when no new snapshots exist", async () => {
    const { root, source, store } = await fixture();
    await snapshot(source, "alpha");
    assert.strictEqual((await seed(store, source)).code, 0);
    const marker = await readFile(join(store, "seeded-from"));
    await rm(join(source, "backups"), { recursive: true });
    const result = await seed(store, source, true);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "no TS project backup snapshots");
    assert.deepStrictEqual(await readFile(join(store, "seeded-from")), marker);
    assert.strictEqual(await readFile(join(store, "projects", "alpha.db"), "utf8"), "snapshot");
    assert.deepStrictEqual((await readdir(root)).toSorted(), ["dev", "source"]);
  });

  it("refuses a running dev server without stopping it or changing its data", async () => {
    const { source, store } = await fixture();
    await snapshot(source, "alpha", newer, "");
    assert.strictEqual((await seed(store, source)).code, 0);
    const server = spawnCli(["serve", "--dir", store], {
      env: { THINGS_WEB_PORT: String(await freePort()) },
    });
    await waitForServer(server, store);
    const marker = await readFile(join(store, "seeded-from"));
    const bytes = await readFile(join(store, "projects", "alpha.db"));
    const result = await seed(store, source, true);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "stop it first");
    assert.isNull(server.child.exitCode);
    assert.deepStrictEqual(await readFile(join(store, "seeded-from")), marker);
    assert.deepStrictEqual(await readFile(join(store, "projects", "alpha.db")), bytes);
    server.child.kill("SIGTERM");
    assert.strictEqual(await server.exited, 0, server.stderr());
    assert.strictEqual((await seed(store, source, true)).code, 0);
  });

  it("allows reset when the lock names a process that has exited", async () => {
    const { source, store } = await fixture();
    await snapshot(source, "alpha");
    assert.strictEqual((await seed(store, source)).code, 0);
    const ended = spawnNode(["-e", ""]);
    assert.strictEqual(await ended.exited, 0);
    await writeFile(
      join(store, "server.lock"),
      JSON.stringify({ pid: ended.child.pid, port: 7719 }),
    );

    const result = await seed(store, source, true);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.isFalse(existsSync(join(store, "server.lock")));
    assert.strictEqual(await readFile(join(store, "projects", "alpha.db"), "utf8"), "snapshot");
  });

  it("refuses malformed locks rather than treating them as an idle store", async () => {
    const { source, store } = await fixture();
    await snapshot(source, "alpha");
    assert.strictEqual((await seed(store, source)).code, 0);
    for (const lock of ["broken", JSON.stringify({ pid: 0, port: 7719 })]) {
      await writeFile(join(store, "server.lock"), lock);
      const result = await seed(store, source, true);
      assert.strictEqual(result.code, 1);
      assert.include(result.stderr, "unreadable");
      assert.strictEqual(await readFile(join(store, "server.lock"), "utf8"), lock);
    }
  });

  it("rejects source overlap and aliases, and configured live destinations", async () => {
    const { root, source, store } = await fixture();
    await snapshot(source, "alpha");
    const alias = join(root, "alias");
    await symlink(source, alias);
    const destinations = [source, join(source, "dev"), root, alias, join(alias, "dev")];
    // A path in another case names the source on a case-insensitive volume.
    const recased = join(root, "SOURCE");
    if (existsSync(recased)) destinations.push(recased, join(recased, "dev"));
    for (const destination of destinations) {
      const result = await seed(destination, source, true);
      assert.strictEqual(result.code, 1);
    }
    const result = await seed(store, source, true, { THINGS_DIR: store });
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isolated");
    assert.isFalse(existsSync(store));
    assert.strictEqual(await readFile(join(source, "backups", "alpha", newer), "utf8"), "snapshot");
  });
});
