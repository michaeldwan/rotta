import type { Effect } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import type { MigrationKey } from "../migrate.ts";
import m0001 from "./0001_init.ts";
import m0002 from "./0002_claim_expiry.ts";
import m0003 from "./0003_summaries.ts";
import m0004 from "./0004_actors.ts";

/**
 * Every migration, keyed `<id>_<name>` for `Migrator.fromRecord`. A migration
 * is a module whose default export is the Effect that applies it. Add one by
 * writing the next-numbered module and listing it here; never edit one that has
 * shipped.
 */
export const migrations: Record<string, Effect.Effect<void, unknown, SqlClient>> = {
  "0001_init": m0001,
  "0002_claim_expiry": m0002,
  "0003_summaries": m0003,
  "0004_actors": m0004,
};

/** This build's project migrations as `[id, name]`, by id: what a database it migrated records. */
export const migrationKeys: ReadonlyArray<MigrationKey> = Object.keys(migrations)
  .map((key): MigrationKey => {
    const [id, ...name] = key.split("_");
    return [Number(id), name.join("_")];
  })
  .toSorted(([a], [b]) => a - b);
