import { SqliteClient } from "@effect/sql-sqlite-node";
import { IdCounter, makeMigrate, migrations as buildMigrations } from "@things/core";
import { Clock, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { existsSync } from "node:fs";
import * as Backup from "./backup.ts";

/**
 * A client on `filename` with the settings the schema relies on: foreign keys
 * enforced, WAL, and a 5000 ms busy timeout. They're set here rather than left
 * to node:sqlite's and the client's defaults, which another driver needn't
 * share. The client holds one connection, so these pragmas apply to every
 * query it runs. An in-memory database keeps `journal_mode=memory`.
 */
const layerClient = (filename: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`PRAGMA journal_mode = WAL`;
      // Replaces the busy timeout the client sets when it opens.
      yield* sql`PRAGMA busy_timeout = 5000`;
    }),
  ).pipe(Layer.provideMerge(SqliteClient.layer({ filename, disableWAL: true })));

/**
 * One project's database file, opened with `layerClient`'s settings and
 * migrated. Provides the `SqlClient` and the `IdCounter` the core's operations
 * run on.
 *
 * A database that existed before this open and has migrations to run is
 * first backed up, with reason `premigrate`, into `backups`: the project's
 * backup directory. `options.migrations` stands in for the build's migrations
 * in tests.
 */
export const layerProjectDatabase = (
  database: string,
  backups: string,
  options: {
    readonly migrations?: Record<string, Effect.Effect<void, unknown, SqlClient>>;
  } = {},
) =>
  Layer.unwrap(
    Effect.sync(() => {
      // Checked before the client opens the file, which creates it.
      const existed = existsSync(database);
      const migrate = makeMigrate(options.migrations ?? buildMigrations, {
        beforeMigrating: () =>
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
            : Effect.void,
      });
      return Layer.mergeAll(Layer.effectDiscard(migrate), IdCounter.layer).pipe(
        Layer.provideMerge(layerClient(database)),
      );
    }),
  );

/**
 * A new database in memory, migrated: what a project with no database reads
 * as. Each build is a database of its own.
 */
export const layerEmptyDatabase = Layer.mergeAll(
  Layer.effectDiscard(makeMigrate(buildMigrations)),
  IdCounter.layer,
).pipe(Layer.provideMerge(layerClient(":memory:")));
