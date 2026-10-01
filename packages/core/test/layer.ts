import { SqliteClient } from "@effect/sql-sqlite-node";
import { Layer } from "effect";
import { IdCounter } from "../src/IdCounter.ts";
import { layerMigrate } from "../src/schema/migrate.ts";

/** A fresh in-memory project database, migrated, with the SQL id counter. */
export const layerMemoryDatabase = () => {
  const sqlite = SqliteClient.layer({ filename: ":memory:" });
  return Layer.mergeAll(layerMigrate, IdCounter.layer).pipe(Layer.provideMerge(sqlite));
};
