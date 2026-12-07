import { assert, describe, it } from "@effect/vitest";
import { Directory, IdCounter, migrate, migrations, UnknownMigrationError } from "@rotta/core";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Backup from "../src/backup.ts";
import * as ProjectDatabase from "../src/ProjectDatabase.ts";
import { DatabaseOpenError, layerEmptyDatabase } from "../src/ProjectDatabase.ts";
import { layerWithServices, withServices } from "./services.ts";

const layerProjectDatabase = (...args: Parameters<typeof ProjectDatabase.layerProjectDatabase>) =>
  layerWithServices(ProjectDatabase.layerProjectDatabase(...args));

const layerDirectoryDatabase = (
  ...args: Parameters<typeof ProjectDatabase.layerDirectoryDatabase>
) => layerWithServices(ProjectDatabase.layerDirectoryDatabase(...args));

const list = (backups: string) => withServices(Backup.list(backups));

const tempDir = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "rotta-db-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true })),
);

/** The build's migrations plus a 5 that adds a table. */
const withExtra = {
  ...migrations,
  "0005_extra": Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`;
  }),
};

/** The migration ids a database file records, and whether it has the `extra` table. */
const inspect = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      recorded: db
        .prepare("SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id")
        .all()
        .map((row) => row["migration_id"]),
      extra: db.prepare("SELECT name FROM sqlite_schema WHERE name = 'extra'").all().length === 1,
      titles: db
        .prepare("SELECT title FROM things ORDER BY id")
        .all()
        .map((row) => row["title"]),
    };
  } finally {
    db.close();
  }
};

const open = (
  database: string,
  backups: string,
  options?: Parameters<typeof layerProjectDatabase>[2],
) => Layer.build(layerProjectDatabase(database, backups, options)).pipe(Effect.scoped);

const insertNote = (title: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const id = yield* (yield* IdCounter).nextThingId;
    yield* sql`INSERT INTO things (id, type, title, created_at, updated_at) VALUES (${id}, 'note', ${title}, 0, 0)`;
  });

/** The connection's settings, and the outcome of an insert naming a thing that doesn't exist. */
const settings = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const [foreignKeys] = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
  const [journal] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
  const [busy] = yield* sql<{ readonly timeout: number }>`PRAGMA busy_timeout`;
  const orphan = yield* Effect.flip(
    sql`INSERT INTO properties (thing_id, key, updated_at) VALUES (999, 'k', 0)`,
  );
  const [properties] = yield* sql<{ readonly n: number }>`SELECT count(*) AS n FROM properties`;
  return {
    foreignKeys: foreignKeys?.foreign_keys,
    journalMode: journal?.journal_mode,
    busyTimeout: busy?.timeout,
    orphan: orphan.reason._tag,
    properties: properties?.n,
  };
});

describe("database settings", () => {
  it.effect("a project database enforces foreign keys, uses WAL and waits 5000 ms when busy", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const filename = join(dir, "things.db");
      const backups = join(dir, "backups");

      const expected: Effect.Success<typeof settings> = {
        foreignKeys: 1,
        journalMode: "wal",
        busyTimeout: 5000,
        orphan: "ConstraintError",
        properties: 0,
      };
      // Both a database the open creates and one it reopens.
      for (let i = 0; i < 2; i++) {
        assert.deepStrictEqual(
          yield* settings.pipe(Effect.provide(layerProjectDatabase(filename, backups))),
          expected,
        );
      }
    }),
  );

  it.effect("the empty database enforces foreign keys and waits 5000 ms when busy", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* settings.pipe(Effect.provide(layerEmptyDatabase)), {
        foreignKeys: 1,
        // An in-memory database has no WAL.
        journalMode: "memory",
        busyTimeout: 5000,
        orphan: "ConstraintError",
        properties: 0,
      });
    }),
  );
});

describe("refusing a database", () => {
  it.effect("refuses a SQLite older than the minimum, naming both versions, before migrating", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const filename = join(dir, "things.db");
      const backups = join(dir, "backups");
      yield* open(filename, backups);
      const { recorded } = inspect(filename);

      const error = yield* Effect.flip(
        open(filename, backups, { migrations: withExtra, minimumSqliteVersion: "999.0.0" }),
      );

      assert.instanceOf(error, DatabaseOpenError);
      const db = new DatabaseSync(":memory:");
      const found = db.prepare("SELECT sqlite_version() AS version").get()?.["version"];
      db.close();
      assert.include(error.message, `SQLite ${String(found)} `);
      assert.include(error.message, "999.0.0");
      // Refused before the migration and its backup.
      assert.isFalse(existsSync(backups));
      assert.deepStrictEqual(inspect(filename).recorded, recorded);
    }),
  );

  it.effect("refuses a file database SQLite leaves out of WAL, naming the mode it kept", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      // The unix-none VFS has no shared memory, so SQLite can't use WAL on it
      // and keeps the file's journal mode rather than failing.
      const filename = `file:${join(dir, "things.db")}?vfs=unix-none`;

      const error = yield* Effect.flip(open(filename, join(dir, "backups")));

      assert.instanceOf(error, DatabaseOpenError);
      assert.include(error.message, "journal mode delete");
      // Refused before migrating.
      const db = new DatabaseSync(join(dir, "things.db"), { readOnly: true });
      const tables = db.prepare("SELECT name FROM sqlite_schema").all();
      db.close();
      assert.lengthOf(tables, 0);
    }),
  );
});

describe("layerProjectDatabase", () => {
  it.effect("migrates a new file, keeps its rows, and doesn't migrate it again", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const filename = join(dir, "things.db");
      const backups = join(dir, "backups");

      yield* insertNote("kept").pipe(Effect.provide(layerProjectDatabase(filename, backups)));

      const reopened = yield* Effect.gen(function* () {
        const sql = yield* SqlClient;
        const again = yield* migrate;
        const titles = yield* sql<{ readonly title: string }>`SELECT title FROM things_live`;
        return { again, titles };
      }).pipe(Effect.provide(layerProjectDatabase(filename, backups)));

      assert.deepStrictEqual(reopened.again, { applied: [], viewsRecreated: false });
      assert.deepStrictEqual(
        reopened.titles.map((row) => row.title),
        ["kept"],
      );
      // A new file and an up-to-date one have nothing to back up.
      assert.isFalse(existsSync(backups));
    }),
  );

  it.effect("backs up a database that existed before migrating it", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const filename = join(dir, "things.db");
      const backups = join(dir, "backups", "things");
      yield* insertNote("kept").pipe(Effect.provide(layerProjectDatabase(filename, backups)));

      yield* open(filename, backups, { migrations: withExtra });

      const files = yield* list(backups);
      assert.lengthOf(files, 1);
      assert.strictEqual(files[0]?.reason, "premigrate");
      // The backup is the database as it was before the migration.
      assert.deepStrictEqual(inspect(files[0]!.path), {
        recorded: [1, 2, 3, 4],
        extra: false,
        titles: ["kept"],
      });
      assert.deepStrictEqual(inspect(filename), {
        recorded: [1, 2, 3, 4, 5],
        extra: true,
        titles: ["kept"],
      });

      // Once migrated, opening it again takes no further backup.
      yield* open(filename, backups, { migrations: withExtra });
      assert.lengthOf(yield* list(backups), 1);
    }),
  );

  it.effect("doesn't back up a database it creates", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const filename = join(dir, "things.db");
      const backups = join(dir, "backups", "things");

      yield* open(filename, backups, { migrations: withExtra });

      assert.deepStrictEqual(inspect(filename), {
        recorded: [1, 2, 3, 4, 5],
        extra: true,
        titles: [],
      });
      assert.isFalse(existsSync(backups));
    }),
  );

  it.effect("refuses a database recording a migration it doesn't have, without a backup", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const filename = join(dir, "things.db");
      const backups = join(dir, "backups", "things");
      yield* open(filename, backups);
      // Another build's migration 5; this build's 5 is a different one.
      const db = new DatabaseSync(filename);
      db.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (5, 'elsewhere')");
      db.close();

      const error = yield* Effect.flip(open(filename, backups, { migrations: withExtra }));

      assert.instanceOf(error, UnknownMigrationError);
      assert.deepStrictEqual((error as UnknownMigrationError).unknown, [[5, "elsewhere"]]);
      assert.isFalse(existsSync(backups));
      assert.deepStrictEqual(inspect(filename), {
        recorded: [1, 2, 3, 4, 5],
        extra: false,
        titles: [],
      });
    }),
  );
});

describe("layerDirectoryDatabase", () => {
  /** The directory's migrations plus a 2 that adds a table. */
  const directoryWithExtra = {
    ...Directory.migrations,
    "0002_extra": Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`;
    }),
  };

  const recorded = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return db
        .prepare("SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id")
        .all()
        .map((row) => row["migration_id"]);
    } finally {
      db.close();
    }
  };

  it.effect("creates the directory without a backup, and backs it up before migrating it", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const filename = join(dir, "directory.db");
      const backups = join(dir, "backups", "@directory");

      yield* Directory.registerProject("things").pipe(
        Effect.provide(layerDirectoryDatabase(filename, backups)),
      );
      assert.isFalse(existsSync(backups));

      yield* Layer.build(
        layerDirectoryDatabase(filename, backups, { migrations: directoryWithExtra }),
      ).pipe(Effect.scoped);

      const files = yield* list(backups);
      assert.lengthOf(files, 1);
      assert.strictEqual(files[0]?.reason, "premigrate");
      assert.deepStrictEqual(recorded(files[0]!.path), [1]);
      assert.deepStrictEqual(recorded(filename), [1, 2]);
    }),
  );
});
