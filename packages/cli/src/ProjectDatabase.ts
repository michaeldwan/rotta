import { SqliteClient } from "@effect/sql-sqlite-node";
import { IdCounter, makeMigrate, migrations as buildMigrations } from "@things/core";
import { Clock, Effect, Layer } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { existsSync } from "node:fs";
import * as Backup from "./backup.ts";

/**
 * One project's database file, opened with node:sqlite and migrated. Provides
 * the `SqlClient` and the `IdCounter` the core's operations run on. node:sqlite
 * enforces foreign keys by default; the client turns on WAL.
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
        Layer.provideMerge(SqliteClient.layer({ filename: database })),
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
).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
