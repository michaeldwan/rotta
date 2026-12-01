import { Directory, makeMigrate, migrations, type Snapshot } from "@things/core";
import { SqliteClient } from "@effect/sql-sqlite-do";
import { createScheduledController, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { pruneBackups, projectBackupPrefix, scheduledBackupKey } from "../src/backupStorage.ts";
import worker from "../src/worker.ts";
import { onDirectory, request, snapshot } from "./helpers.ts";

const cron = "0 3 * * *";
const scheduled = (scheduledTime: number) =>
  worker.scheduled(createScheduledController({ cron, scheduledTime }), env);

const backup = async (key: string) => {
  const object = await env.BACKUPS.get(key);
  expect(object, key).not.toBeNull();
  return object!.json<Snapshot>();
};

it("backs up every available project and the directory with no user session", async () => {
  const name = "zeta/copy";
  const directory = env.Directory.getByName("directory");
  await directory.registerUser("backup-user");
  await directory.registerProject("aaa-missing");
  const project = env.Project.getByName(name);
  await project.importSnapshot(snapshot({ sequences: [["comments", 42]] }));
  await onDirectory(Directory.addAlias(name, "saved-alias"));
  const before = await project.exportSnapshot();
  expect(before).toHaveProperty("snapshot");
  const now = Date.now();
  // The missing project sorts before the healthy one.
  await expect(scheduled(now)).rejects.toThrow(/Backup failed for 1 operation/);
  const key = scheduledBackupKey(projectBackupPrefix(name), now);
  expect(await backup(key)).toEqual("snapshot" in before && before.snapshot);

  const rows = await backup(scheduledBackupKey("backups/directory/", now));
  expect(rows.migrations).toEqual([[1, "directory"]]);
  const user = rows.tables["users"]!.rows.find((row) => row.includes("backup-user"));
  const registration = rows.tables["projects"]!.rows.find((row) => row.includes(name));
  expect(user).toBeDefined();
  expect(registration).toBeDefined();
  expect(rows.tables["aliases"]!.rows).toContainEqual([
    "saved-alias",
    registration![0],
    expect.any(Number),
  ]);

  await runInDurableObject(project, (_instance, state) => {
    state.storage.sql.exec("UPDATE things SET title = 'after the backup'");
  });
  const replaced = await project.exportSnapshot();
  const auth = { browser: "imp@example.com" };
  expect((await request("POST", "/_/restore", auth, { project: name, key })).status).toBe(404);
  expect(await project.exportSnapshot()).toEqual(replaced);

  // Duplicate deliveries preserve the first backup for a scheduled time.
  await expect(scheduled(now)).rejects.toThrow(/Backup failed for 1 operation/);
  expect(await backup(key)).toEqual("snapshot" in before && before.snapshot);

  const result = await exports.BackupAdmin.restoreProject(name, key);
  if (!("saved" in result)) throw new Error(JSON.stringify(result));
  expect(await backup(result.saved)).toEqual("snapshot" in replaced && replaced.snapshot);
  expect(await project.exportSnapshot()).toEqual(before);
});

it("rejects other projects' keys and backups at older migrations", async () => {
  const name = "versioned-backup";
  const project = env.Project.getByName(name);
  await project.importSnapshot(snapshot());
  const before = await project.exportSnapshot();

  const key = `${projectBackupPrefix(name)}older.json`;
  await env.BACKUPS.put(key, JSON.stringify(snapshot({ migrations: [[1, "init"]] })));
  expect(
    await exports.BackupAdmin.restoreProject(name, "backups/projects/other/backup.json"),
  ).toMatchObject({ refused: { status: 400, code: "validation" } });
  expect(await exports.BackupAdmin.restoreProject(name, key)).toMatchObject({
    refused: { status: 409, code: "migrations_differ", detail: { behind: "snapshot" } },
  });
  const incomplete = `${projectBackupPrefix(name)}incomplete.json`;
  await env.BACKUPS.put(incomplete, JSON.stringify(snapshot({ sequences: [] })));
  expect(await exports.BackupAdmin.restoreProject(name, incomplete)).toMatchObject({
    refused: { status: 400, code: "validation" },
  });
  const missing = `${projectBackupPrefix(name)}missing.json`;
  expect(await exports.BackupAdmin.restoreProject(name, missing)).toMatchObject({
    refused: { status: 404, code: "not_found" },
  });
  const { objects } = await env.BACKUPS.list({ prefix: projectBackupPrefix(name) });
  expect(objects.map(({ key }) => key)).not.toContainEqual(expect.stringContaining("-prerestore-"));
  expect(await project.exportSnapshot()).toEqual(before);
});

it("includes tables introduced by a newer build in the backup", async () => {
  const name = "newer-backup";
  const project = env.Project.getByName(name);
  await project.importSnapshot(snapshot());
  await runInDurableObject(project, (_instance, state) => {
    state.storage.sql.exec('CREATE TABLE "future table" (id INTEGER PRIMARY KEY, value TEXT)');
    state.storage.sql.exec('INSERT INTO "future table" VALUES (1, ?)', "future data");
    state.storage.sql.exec(
      "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (99, 'future')",
    );
  });
  const time = Date.now();
  await project.backup(time);
  const saved = await backup(scheduledBackupKey(projectBackupPrefix(name), time));
  expect(saved.migrations).toContainEqual([99, "future"]);
  expect(saved.tables["future table"]?.rows).toEqual([[1, "future data"]]);
  expect(saved.tables["effect_sql_migrations"]).toBeUndefined();
});

it("backs up and restores a project whose encoded name is too long for an R2 key", async () => {
  const name = "long/".repeat(180) + "project";
  const project = env.Project.getByName(name);
  await project.importSnapshot(snapshot());
  const scope = projectBackupPrefix(name);
  expect(scope).not.toBe(projectBackupPrefix(name + "2"));
  const time = Date.now();
  await project.backup(time);
  const key = scheduledBackupKey(scope, time);
  expect(key.length).toBeLessThanOrEqual(1024);
  const restored = await exports.BackupAdmin.restoreProject(name, key);
  expect(restored).toHaveProperty("saved");
  if ("saved" in restored) expect(restored.saved.length).toBeLessThanOrEqual(1024);
});

it("keeps a write that lands during the pre-restore save", async () => {
  const name = "racing-restore";
  const project = env.Project.getByName(name);
  await project.importSnapshot(snapshot());
  const time = Date.now();
  await project.backup(time);
  const prefix = projectBackupPrefix(name);
  const key = scheduledBackupKey(prefix, time);
  await runInDurableObject(project, (_instance, state) => {
    state.storage.sql.exec("UPDATE things SET title = 'before restore'");
  });
  const before = await project.exportSnapshot();

  const result = await runInDurableObject(project, async (instance, state) => {
    const bucket = env.BACKUPS;
    const originalPut = bucket.put.bind(bucket);
    const put = vi.spyOn(bucket, "put").mockImplementation(async (key, body, options) => {
      const stored = await originalPut(key, body, options);
      state.storage.sql.exec("UPDATE things SET title = 'racing write'");
      await state.storage.sync();
      return stored;
    });
    try {
      return await instance.restoreBackup(key);
    } finally {
      put.mockRestore();
    }
  });

  expect(result).toMatchObject({ refused: { status: 409, code: "changed" } });
  const { objects } = await env.BACKUPS.list({ prefix });
  const saved = objects.find(({ key }) => key.includes("-prerestore-"));
  expect(saved).toBeDefined();
  expect(await backup(saved!.key)).toEqual("snapshot" in before && before.snapshot);
  const current = await project.exportSnapshot();
  expect("snapshot" in current && current.snapshot.tables["things"]!.rows[0]).toContain(
    "racing write",
  );
});

it("saves the original schema and rows before opening a project with pending migrations", async () => {
  const name = "pre-migration";
  const project = env.Project.getByName(name);
  await env.Directory.getByName("directory").registerProject(name);
  await runInDurableObject(project, async (_instance, state) => {
    await Effect.runPromise(
      makeMigrate({ "0001_init": migrations["0001_init"]! }).pipe(
        Effect.provide(SqliteClient.layer({ storage: state.storage })),
      ),
    );
    state.storage.sql.exec(
      "INSERT INTO things (id, type, title, created_at, updated_at) VALUES (1, 'note', 'prior', 0, 0)",
    );
    state.storage.sql.exec("UPDATE counters SET value = 1 WHERE name = 'things'");
  });
  const time = Date.now();
  const prefix = projectBackupPrefix(name);
  await project.backup(time);
  const key = scheduledBackupKey(prefix, time);
  expect(await exports.BackupAdmin.restoreProject(name, key)).toMatchObject({
    refused: { status: 409, code: "migrations_differ" },
  });
  await project.backup(time + 1);
  expect((await backup(scheduledBackupKey(prefix, time + 1))).migrations).toEqual([[1, "init"]]);
  expect((await env.BACKUPS.list({ prefix })).objects).toHaveLength(2);
  await env.BACKUPS.delete([key, scheduledBackupKey(prefix, time + 1)]);
  await runInDurableObject(project, async (instance, state) => {
    const put = vi.spyOn(env.BACKUPS, "put").mockRejectedValue(new Error("R2 unavailable"));
    try {
      await expect(instance.exportSnapshot()).rejects.toThrow(
        /pre-migration backup.*R2 unavailable/,
      );
      expect(
        state.storage.sql.exec("SELECT migration_id FROM effect_sql_migrations").toArray(),
      ).toEqual([{ migration_id: 1 }]);
    } finally {
      put.mockRestore();
    }
  });
  const result = await project.exportSnapshot();
  expect(result).toHaveProperty("snapshot");
  const { objects } = await env.BACKUPS.list({ prefix: projectBackupPrefix(name) });
  expect(objects).toHaveLength(1);
  expect(objects[0]!.key).toContain("-premigrate-");
  const saved = await backup(objects[0]!.key);
  expect(saved.migrations).toEqual([[1, "init"]]);
  expect(saved.tables["things"]!.rows[0]).toContain("prior");
  expect(saved.tables["actors"]).toBeUndefined();
});

it("expires backups by upload age and only inside the backup prefix", async () => {
  const age = 30 * 24 * 60 * 60 * 1000;
  const key = "backups/directory/some-backup.json";
  const expired = await env.BACKUPS.put(key, "{}");
  if (expired === null) throw new Error("put failed");
  await env.BACKUPS.put("unrelated", "{}");
  await pruneBackups(env.BACKUPS, expired.uploaded.getTime() + age - 1);
  expect(await env.BACKUPS.head(key)).not.toBeNull();
  await pruneBackups(env.BACKUPS, expired.uploaded.getTime() + age);
  expect(await env.BACKUPS.head(key)).toBeNull();
  expect(await env.BACKUPS.head("unrelated")).not.toBeNull();
});
