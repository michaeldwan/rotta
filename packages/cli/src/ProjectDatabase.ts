import { Directory, IdCounter, makeMigrate, migrations as buildMigrations } from "@things/core";
import { Clock, Data, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { existsSync } from "node:fs";
import * as Backup from "./backup.ts";

/**
 * The oldest SQLite the schema, views and core queries work on: the JSON
 * functions they call (json_each, json_extract) are built in from 3.38.0,
 * where before they were an optional extension. Everything else is older
 * (STRICT tables 3.37, RETURNING 3.35, window functions 3.25, upsert 3.24,
 * WITH RECURSIVE 3.8.3, WITHOUT ROWID 3.8.2).
 */
export const minimumSqliteVersion = "3.38.0";

/** A database this SQLite can't open with the settings the schema relies on. */
export class DatabaseOpenError extends Data.TaggedError("DatabaseOpenError")<{
  readonly message: string;
}> {}

/** Whether dotted version `found` is older than `minimum`. */
const olderThan = (found: string, minimum: string) => {
  const a = found.split(".").map(Number);
  const b = minimum.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
};

/**
 * The SQLite client for the runtime this process runs on: bun:sqlite's under
 * bun, node:sqlite's under Node. node:sqlite's client opens with extension
 * loading allowed, which bun's macOS build (the system SQLite) refuses, so
 * under bun every open would fail. Both are imported here, when the first
 * database opens, so neither runtime loads the other's module. Each client's
 * own WAL switch is off: `layerClient` sets WAL and checks it took. A file
 * that can't be opened is a defect, as it was before the clients typed it as
 * a `SqlError`.
 */
export const layerSqlite = (filename: string, readonly = false, busyTimeout?: number) =>
  Layer.unwrap(
    Effect.promise((): Promise<Layer.Layer<SqlClient>> =>
      process.versions.bun !== undefined
        ? import("@effect/sql-sqlite-bun").then(({ SqliteClient }) =>
            Layer.orDie(SqliteClient.layer({ filename, readonly, disableWAL: true, busyTimeout })),
          )
        : import("@effect/sql-sqlite-node").then(({ SqliteClient }) =>
            Layer.orDie(SqliteClient.layer({ filename, readonly, disableWAL: true, busyTimeout })),
          ),
    ),
  );

/**
 * A read-only client on a database file as it is: nothing is migrated or set,
 * and a missing file isn't created. It writes nothing to a file in
 * rollback-journal mode, which a backup is, and a project database that pull
 * has just created. Beside a file in WAL mode, which a project
 * database is once a server or a command has opened it (`layerClient`),
 * SQLite makes `-wal` and `-shm` files to read it and leaves them.
 */
export const layerReadOnlyDatabase = (filename: string) => layerSqlite(filename, true);

/**
 * A client on `filename` with the settings the schema relies on: foreign keys
 * enforced, WAL, and a 5000 ms busy timeout. They're set here rather than left
 * to the driver's and the client's defaults, which another driver needn't
 * share. The client holds one connection, so these pragmas apply to every
 * query it runs.
 *
 * Opening refuses a SQLite older than `minimumSqliteVersion` (a test passes
 * its own minimum), and a file database left out of WAL: SQLite keeps the old
 * journal mode rather than failing when it can't use WAL, as on a filesystem
 * without shared memory. An in-memory database keeps `journal_mode=memory`.
 */
const layerClient = (filename: string, minimum = minimumSqliteVersion) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const [version] = yield* sql<{
        readonly version: string;
      }>`SELECT sqlite_version() AS version`;
      const found = version?.version ?? "unknown";
      if (version === undefined || olderThan(found, minimum)) {
        return yield* new DatabaseOpenError({
          message: `open ${filename}: SQLite ${found} is too old; things needs SQLite ${minimum} or newer`,
        });
      }
      yield* sql`PRAGMA foreign_keys = ON`;
      const [journal] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode = WAL`;
      const mode = journal?.journal_mode;
      const expected = filename === ":memory:" ? "memory" : "wal";
      if (mode !== expected) {
        return yield* new DatabaseOpenError({
          message: `open ${filename}: PRAGMA journal_mode = WAL left journal mode ${mode ?? "unknown"}; things needs WAL, which SQLite can't use here (for example on a filesystem without shared memory)`,
        });
      }
      // Replaces the busy timeout the client sets when it opens.
      yield* sql`PRAGMA busy_timeout = 5000`;
    }),
  ).pipe(Layer.provideMerge(layerSqlite(filename)));

/**
 * One project's database file, opened with `layerClient`'s settings and
 * migrated. Provides the `SqlClient` and the `IdCounter` the core's operations
 * run on.
 *
 * A database that existed before this open and has migrations to run is
 * first backed up, with reason `premigrate`, into `backups`: the project's
 * backup directory. `options.migrations` stands in for the build's migrations
 * in tests, and `options.minimumSqliteVersion` for `minimumSqliteVersion`.
 */
export const layerProjectDatabase = (
  database: string,
  backups: string,
  options: {
    readonly migrations?: Record<string, Effect.Effect<void, unknown, SqlClient>>;
    readonly minimumSqliteVersion?: string;
  } = {},
) =>
  Layer.unwrap(
    Effect.sync(() => {
      const migrate = makeMigrate(options.migrations ?? buildMigrations, {
        beforeMigrating: premigrateBackup(database, backups),
      });
      return Layer.mergeAll(Layer.effectDiscard(migrate), IdCounter.layer).pipe(
        Layer.provideMerge(layerClient(database, options.minimumSqliteVersion)),
      );
    }),
  );

/**
 * The store's directory database (`Directory` in the core), opened with
 * `layerClient`'s settings and migrated with the directory's migrations. Like
 * a project's, a directory database that existed before this open and has
 * migrations to run is first backed up, with reason `premigrate`, into
 * `backups`.
 */
export const layerDirectoryDatabase = (
  database: string,
  backups: string,
  options: {
    readonly migrations?: Record<string, Effect.Effect<void, unknown, SqlClient>>;
  } = {},
) =>
  Layer.unwrap(
    Effect.sync(() => {
      const migrate = Directory.makeMigrate(options.migrations ?? Directory.migrations, {
        beforeMigrating: premigrateBackup(database, backups),
      });
      return Layer.effectDiscard(migrate).pipe(Layer.provideMerge(layerClient(database)));
    }),
  );

/**
 * The `beforeMigrating` that backs `database` up into `backups` with reason
 * `premigrate` when it existed before this call: called before the client
 * opens the file, which creates it.
 */
const premigrateBackup = (database: string, backups: string) => {
  const existed = existsSync(database);
  return () =>
    existed
      ? Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Backup.create(database, backups, "premigrate", now),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new Backup.BackupError({
                message: `back up ${database} before migrating it: ${cause.message}`,
                cause,
              }),
          ),
          Effect.asVoid,
        )
      : Effect.void;
};

/**
 * A new database in memory, migrated: what a project with no database reads
 * as. Each build is a database of its own.
 */
export const layerEmptyDatabase = Layer.mergeAll(
  Layer.effectDiscard(makeMigrate(buildMigrations)),
  IdCounter.layer,
).pipe(Layer.provideMerge(layerClient(":memory:")));
