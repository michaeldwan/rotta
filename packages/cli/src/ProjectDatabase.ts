import { SqliteClient } from "@effect/sql-sqlite-node";
import { IdCounter, layerMigrate } from "@things/core";
import { Layer } from "effect";

/**
 * One project's database file, opened with node:sqlite and migrated. Provides
 * the `SqlClient` and the `IdCounter` the core's operations run on. node:sqlite
 * enforces foreign keys by default; the client turns on WAL.
 */
export const layerProjectDatabase = (filename: string) =>
  Layer.mergeAll(layerMigrate, IdCounter.layer).pipe(
    Layer.provideMerge(SqliteClient.layer({ filename })),
  );
